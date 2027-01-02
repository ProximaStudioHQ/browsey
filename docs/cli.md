# Browsey CLI reference

[Getting started](../README.md) · [Usage](#usage) · [Recipes](#capture-once-replay-without-a-model) · [Batches](#repeat-a-bounded-action-safely) · [Suite format](#suite-format) · [Runtime](#driving-the-browser-runtime)

## Usage

The examples use the installed project binary. In the Browsey source checkout substitute `./bin/browsey`. For a shared agent environment, `npm run install-local` from the checkout installs the CLI and skill outside the application.

`browsey init` creates only `.browsey/config.json`, the committed marker for
the checkout. After that, relative verification suite and storage-state paths
resolve from that root even when the agent runs Browsey from a nested
directory. Re-running init is safe; Browsey refuses to overwrite malformed or
unsupported config.

To diagnose the local installation independently, run the two checks separately.

```sh
./node_modules/.bin/browsey doctor
./node_modules/.bin/browsey self-test
```

Then use a persistent browser session:

```sh
./node_modules/.bin/browsey session start https://example.com --json
./node_modules/.bin/browsey page <session-id> --json
./node_modules/.bin/browsey screenshot <session-id> --json
./node_modules/.bin/browsey session status <session-id> --json
./node_modules/.bin/browsey session stop <session-id> --json
```

An authenticated session can reuse a Browsey-owned named profile or seed a
provider-supported Playwright storage-state file. Send either option through
stdin so its reference does not appear in the process list:

```sh
printf '%s' '{"url":"https://example.com/account","profile_key":"account"}' \
  | ./node_modules/.bin/browsey session start --input - --json

printf '%s' '{"url":"https://example.com/account","storage_state":"./private/auth.storage.json"}' \
  | ./node_modules/.bin/browsey session start --input - --json
```

Use one mechanism per session. `profile_key` refers to state managed under
Browsey's machine-local store; `storage_state` names an existing file and does
not place its contents in the command or receipt.

For a known long-running workflow, opt that session into longer bounded leases:

```sh
./node_modules/.bin/browsey session start https://example.com \
  --idle-lease-ms 900000 \
  --hard-lease-ms 3600000 \
  --json
```

Screenshots can be kept small for vision models without changing the browser
viewport or responsive layout:

```sh
./node_modules/.bin/browsey screenshot <session-id> --detail low --format jpeg --quality 60 --json
./node_modules/.bin/browsey screenshot <session-id> --target "main" --detail standard --json
./node_modules/.bin/browsey screenshot <session-id> --full-page --annotate --detail low --json
```

`low`, `standard`, and `high` are post-capture pixel budgets. The receipt
returns an opaque `evidence:<id>` reference and image metadata, never a local
path or base64 blob. An authenticated server consumer retrieves the bytes with
`GET /evidence/:id`.

Routine mutations use the typed action rail. Read sensitive JSON from stdin so
values do not appear in the process list:

```sh
printf '%s' '{"action":{"type":"fill","target":{"role":"textbox","name":"Email"},"value":"person@example.com"}}' \
  | ./node_modules/.bin/browsey action <session-id> --input - --json
```

Browsey hides every typed value, and any later page text or URL that contains
it, until the session ends. To read the result of ordinary input such as a
search word, add `"secret": false` to that `fill` or `select` action, or pass
`--not-secret` to `command`. Browsey ignores that while a password, one-time code
or card field on the page holds text. It can't check frames from another site, so
never do this for passwords, codes or tokens.

A click must say how Browsey should prove the effect:

```sh
printf '%s' '{"action":{"type":"click","target":{"role":"button","name":"Save"}},"postcondition":{"kind":"text_visible","text":"Saved"}}' \
  | ./node_modules/.bin/browsey action <session-id> --input - --json
```

Other entry points:

```sh
./node_modules/.bin/browsey verify path/to/x.suite.json  # repeatable frontend verification
./node_modules/.bin/browsey inspect https://example.com  # one-shot page inspection
./node_modules/.bin/browsey serve                        # authenticated HTTP API
./node_modules/.bin/browsey --help
```

`verify` exit codes: **0** pass · **1** a step/assertion failed · **2** usage,
file, or parse error.

Flags:

- `verify <suite.json|directory> [--headed] [--json|--brief] [--require-outcome] [--target-origin <origin>] [--expected-suites <n>] [--expected-sha256 <hex>] [--no-ignores] [--provider <name>] [--checks <trusted-module.mjs>]`
- `inspect <url> [--json] [--screenshot] [--settle <ms>]`

Persistent local runtimes start automatically over an owner-only Unix socket.
Sessions have idle and maximum-lifetime leases as a crash backstop, but callers
should still run `session stop` in cleanup. Defaults remain five idle minutes
and thirty total minutes. Per-session values are bounded to one day idle and
seven days total; a runtime operator can lower those ceilings with
`BROWSEY_SESSION_MAX_IDLE_MS` and `BROWSEY_SESSION_MAX_HARD_MS`. A provider may
still end its browser earlier. After Browsey reaps a lease-expired session, a
later `session_expired` receipt includes the last safe HTTP(S) URL when one was
observed, as a cheap restart hint—not a claim that destroyed state is resumable.

## Local recordings

To limit new recordings from local sessions, `inspect` and `verify`, create
`recordings.json` in `BROWSEY_HOME` (normally `~/.browsey`). All local callers
sharing that home use the same settings. Only `enabled` is required. The other
values shown here are the defaults.

```json
{ "enabled": true, "days": 14, "max_gb": 10, "minimum_days": 2, "keep_free_gb": 30 }
```

The first use each UTC day starts a low-priority cleanup process. It removes
the oldest registered days after 14 full days, or earlier to keep managed
files within 10 GB and 30 GB free (decimal GB). The current day and at least
two full days are protected. Limits are approximate. A warning tells you if
the protected window prevents cleanup from meeting them. Sessions can continue.
The next cleanup retries an interrupted day. If managed lists remain and
cleanup falls more than two days behind, session start, `inspect`, `verify`
and `records` warn you. Run `records prune` to see any error and the count
of changed or unsafe files skipped.

With `--json` on `session start`, `inspect` or `verify`, and with `verify --brief`,
recording warnings appear once in the top-level `recording_warnings` array.
For example, `"recording_warnings": ["Storage limit reached. Recent recordings are protected."]`.
The field is absent when there are no warnings. Text mode writes warnings
to stderr. Warnings do not change the exit code.

On a quiet command, watched channels still report zero events inline and
can omit their empty log files. A screenshot's `expires_by` gives its scheduled
expiry in UTC. Export important evidence immediately to a new path outside
the store. Use a file for one evidence ID or a directory for a trace or session.

```sh
./node_modules/.bin/browsey screenshot <session-id> --out ./report.png --json
./node_modules/.bin/browsey records keep <evidence-id> --out ./saved.png
./node_modules/.bin/browsey records keep <trace-id> --out ./saved-trace
./node_modules/.bin/browsey records keep <session-id> --out ./saved-session
./node_modules/.bin/browsey records prune --dry-run
./node_modules/.bin/browsey records prune
```

Exports cover the registered files still available at copy time and can
contain sensitive data. If `records keep` finds no managed recording, check
the original path or a previous export. Earlier files
and files written with cleanup off stay in place. Removing the setting or
setting `enabled` to `false` disables management. An unreadable or invalid file
also disables it and prints a warning. Hosted servers and stores selected with
`BROWSEY_ARTIFACT_ROOT` are outside this policy.

## Capture once, replay without a model

For stable read-only acquisition work, an agent can capture one successful
browser run and promote the safe parts into an immutable Recipe. Healthy
Recipe replay uses ordinary Browsey actions and page maps, makes zero
Browsey-side model calls, and returns a proved Acquisition Receipt.

```sh
# Start an empty journal.
./node_modules/.bin/browsey capture start --json

# Join one complete browser session to it.
./node_modules/.bin/browsey session start --capture <capture-id> --json
./node_modules/.bin/browsey action <session-id> --capture <capture-id> --input - --json
./node_modules/.bin/browsey page <session-id> --capture <capture-id> --json
./node_modules/.bin/browsey session stop <session-id> --capture <capture-id> --json

# Finalize and compile it using an explicit extraction/output declaration.
./node_modules/.bin/browsey capture finish <capture-id> --json
./node_modules/.bin/browsey recipe promote <capture-id> --input promotion.json

# Optional: turn selected safe URL values into named typed inputs.
./node_modules/.bin/browsey recipe inspect <recipe-id> --version 1 --eligible-inputs
./node_modules/.bin/browsey recipe derive <recipe-id> 1 --input derive.json
./node_modules/.bin/browsey recipe tool <recipe-id> --version 2

# A candidate must prove itself before it can become active. V3 specifically
# requires an alternate parameter input.
./node_modules/.bin/browsey recipe validate <recipe-id> <version> --provider local
./node_modules/.bin/browsey recipe activate <recipe-id> <version> --input activation.json
./node_modules/.bin/browsey recipe replay <recipe-id> --provider local
```

Recipe v1 is intentionally narrow: literal navigation, exact semantic link
following with URL proof, and bounded extraction from a complete page map.
Fills, buttons, arbitrary commands, redacted URLs, incomplete observations,
and failed operations make the whole capture `not_compilable`; Browsey never
writes a partial Recipe. If a page later drifts, replay returns
`repair_required` with null output and diagnostic evidence. The caller can
run a fresh discovery, validate a new candidate, and atomically activate it.

Library consumers can import capture and Recipe APIs from `browsey/capture`
and `browsey/recipes`. The authenticated HTTP service exposes the same
capture, lifecycle, validation, and replay nouns.

Recipe schema v2 adds only optional entry guards. A guard checks current state
after the session starts and before node zero—for example, that the expected
account UI is visible—and returns `auth_required` or `page_drifted` before
replay can do work. Selector guards use a fixed direct-DOM check; an
accessibility snapshot is never treated as proof that a selector is absent.
Recipe v1 remains valid and immutable.

Recipe schema v3 adds explicit parameterized replay without turning Recipes
into string templates. Browsey can list eligible whole path segments, query
values, and structured fragment-query values from a literal v1/v2 Recipe. A
human or agent selects those slots once and supplies each input's stable name,
plain-English title and description, closed JSON Schema, and one built-in
codec. The origin, route structure, parameter names, actions, proofs,
extraction, and output schema stay immutable.

Every v3 replay validates and binds all inputs before browser acquisition,
installs the Recipe's exact host allowlist for Local or Steel, proves the
assembled final URL, and keeps bound values out of public Recipes, receipts,
traces, and generated tool definitions. Activation requires a successful
validation with canonical values different from the captured baseline; the
private store compares keyed HMAC commitments and never persists the raw
values. Derivation can explicitly add fixed CDN/API resource hosts that the
page requires, but replay inputs can never change them. Private-network
destinations are denied by default. An explicit Local development Recipe may
opt in; Steel may not.

Recipe schema v4 adds one narrower fallback for filters that cannot be reduced
to a stable URL: exact native GET forms. It can set exact text/search/date/
month/week/time/number fields, native selects, and checkboxes; prove their
private state; submit one inspected GET form; wait for closed stable result
proofs; and extract through the existing page-map contract. It has no generic
click node, POST, script hook, branch, loop, or repair brain.

The v4 and v5 guard connects through CDP before target navigation. It checks the
host, method, body and override policy, including redirects in the guarded tab.
It blocks WebSockets and requests service-worker bypass. The Local tests use
loopback servers and check that a redirect to an undeclared host never arrives.
Host checks cannot pin the browser's DNS resolution. Use network isolation for
untrusted sites. Live hosted behavior needs separate confirmation. A seeded profile is read without writeback. Replay returns output
only when control proofs, GET-form inspection, stable result proofs, extraction,
output schema, cleanup, and final protocol attestation all pass. Lost
attestation after submit is `effect_uncertain` with null output and no automatic
retry.

To capture a possible v4 flow from the CLI, pass the guarded start settings on
stdin so the profile reference does not enter the process list:

```sh
printf '%s' '{"url":"https://golf.example/search","profile_writeback":false,"network_policy":{"mode":"protocol_read_only_v1","allowed_hosts":["golf.example"],"allow_private_networks":false}}' \
  | ./node_modules/.bin/browsey session start --input - --capture <capture-id> --json
```

Promotion remains explicit: its v4 declaration maps every captured control
and GET submit to a typed node. The capture must have used the same guard and
must end with a complete, unviolated cleanup attestation. Calendar-grid
clicks, login POSTs, GraphQL POSTs, file inputs, and WebSockets remain
unsupported instead of being mislabeled safe.

Recipe schema v5 adds proved read-only semantic button clicks behind the same
guard: exactly one button identified by role and accessible name — no
selectors, coordinates, refs, scripts, or generic links. It covers two closed
forms. A one-click node must prove a closed observable result (a semantic
element appearing or disappearing, or a declared URL query value). A bounded
repeat node covers the generic Show-more shape: re-resolve the exact button
fresh before every iteration, mark dispatch, click once through the typed
action transaction, prove strictly monotonic progress (a declared semantic
element count grows), and stop only when the exact target is gone after at
least one proved click — under a strict small `max_clicks` bound. A target
already gone before any click (indistinguishable from a renamed button), a
still-present button at the bound, missing progress, drift, or ambiguity
fails closed with null output. A fixed
pre-dispatch inspection refuses any form-submitting control, so form dispatch
stays exclusively in v4's inspected GET-form vocabulary; v4 additionally
refuses submit buttons whose present `formmethod`/`formaction`/`formenctype`
attributes would override the proved GET before dispatch is ever marked.
Promotion to v5 stays explicit: captured exact proved button clicks are
evidence, and the declaration must supply the closed repeat and proof
semantics; repeated captured clicks are covered only by a declared bounded
repeat of the same exact button, and only between its mapped click and the
next explicitly mapped interaction.

## Repeat a bounded action safely

For a visible list where the same proved click must happen once per item,
`run_batch` avoids making an agent rediscover and reason through every click.
Browsey discovers a bounded collection, derives opaque item IDs, checkpoints
each item before dispatch, proves the declared result, and records the outcome
in a durable ledger under `~/.browsey/batches/`.

```json
{
  "schema_version": 1,
  "batch_id": "confirm-visible-items",
  "run_key": "job-2026-07-29-001",
  "entry_guards": [
    {
      "id": "expected-page",
      "proof": { "kind": "url_contains", "text": "/items" },
      "failure_label": "page_drifted"
    }
  ],
  "collection": {
    "container_selector": ".item",
    "key": {
      "selector": "[data-item-id]",
      "source": "attribute",
      "attribute": "data-item-id"
    }
  },
  "steps": [
    {
      "id": "confirm",
      "action": "click",
      "target": { "scope": "item", "selector": "button.confirm" },
      "proof": {
        "kind": "visible",
        "target": { "scope": "item", "selector": ".confirmed" }
      }
    }
  ],
  "policy": {
    "max_items": 50,
    "max_failures": 2,
    "between_items_ms": { "min": 250, "max": 750 },
    "settle_ms": 100,
    "click_strategy": "direct"
  }
}
```

```sh
./node_modules/.bin/browsey batch run <session-id> --input batch-plan.json --json
./node_modules/.bin/browsey batch status <ledger-id> --json
```

Repeating the same `batch_id` and `run_key` with the same plan skips confirmed
items. Reusing the key with changed behavior fails closed. A transport failure
after dispatch begins marks the item `uncertain` and stops the batch; Browsey
will not blindly repeat it. One deadline covers queueing, ledger-lock waits,
browser work, and pacing, and any post-ledger failure returns the recovery
ledger ID. V1.2 is deliberately limited to low-risk,
click-only work on one current visible collection. It does not support
purchases, offers, deletion, pagination, a general DAG, automatic repair, or
automatic demonstration-to-Batch-Plan compilation.

The optional `paced_pointer` click strategy adds bounded inter-item timing and
curved pointer movement beneath the same click/proof contract. It is an
operating style, not a bot-detection guarantee. Library consumers can validate
Batch Plans and ledger receipts through `browsey/batches`. Local and Steel
advertise this capability; Firecrawl reports it unsupported until its trusted
fixed-helper path has equivalent proof.

### Remote provider (Steel)

```sh
STEEL_API_KEY=... ./node_modules/.bin/browsey verify path/to/x.suite.json --provider steel
```

The same direct session loop works remotely:

```sh
STEEL_API_KEY=... ./node_modules/.bin/browsey session start https://example.com --provider steel --json
./node_modules/.bin/browsey page <session-id> --json
./node_modules/.bin/browsey screenshot <session-id> --json
./node_modules/.bin/browsey session stop <session-id> --json
```

Optional: `STEEL_USE_PROXY=1`, `STEEL_SOLVE_CAPTCHA=1`. Steel is a **remote**
browser — it can only reach **public sites**, not `localhost`.

## Suite format

A suite has one `target` URL and a non-empty array of `steps`. Browsey opens the target before the first step. A step can inspect the current page, issue a command or perform a typed action. A typed click requires a postcondition. Top-level expectations inspect the final page or the session's event stream.

```json
{
  "suite": "Order review",
  "target": "${ORDER_URL}",
  "viewport": { "width": 390, "height": 844 },
  "steps": [
    { "expect": { "element_text": { "selector": "#state", "equals": "Pending" } } },
    {
      "action": { "type": "click", "target": { "role": "button", "name": "Review order" } },
      "postcondition": { "kind": "text_visible", "text": "Confirm approval" },
      "expect": [
        { "accessible_role": { "role": "dialog", "name": "Confirm approval" } },
        { "focused": { "selector": "#cancel" } }
      ],
      "checkpoint": "dialog"
    }
  ],
  "expect": ["no_console_errors", "no_failed_requests"]
}
```

`viewport` is independent of auth/session reuse and takes integer `width` and
`height` values from 1 through 10000. If the configured provider cannot apply
the requested viewport, session startup fails instead of silently using its
default size.

- **Suite-level `expect`** can check the final DOM, slowest action or session-wide request and console evidence. The observer covers a single page's browser-reported HTTP(S) traffic. Popups, service workers, lost events, overflow and requests that never finish can invalidate coverage. WebSocket messages and future timers are outside the window.
- **Step `expect`** takes one assertion or an array. `text_visible`,
  `url_contains`, `visible`, `gone`, `checked`, and others map a bare value
  to their primary arg (`{ "text_visible": "Welcome" }`).
- **Typed action steps** use the same action and proof contract as
  `browsey action`. A click therefore cannot pass merely because the browser
  driver accepted it; its declared outcome must be observed.
- A verification listener attaches before the first navigation and spans typed actions. The result includes per-channel coverage. Lost or truncated observation fails the suite, and so does a request that is still running at the end. A step that makes no claim about requests can pass while one is running. Its `coverage.network.running` lists it.
- **Command steps** remain the explicit low-level rail. When they declare a
  state assertion, Browsey reads fresh page state before deciding the step.
- Verification stops after the first failed step. Later dependent steps are
  returned as `skipped` instead of running against an unknown page state.

`page_map` separates visible `content` from actionable `elements`. Display-only
headings, paragraphs, summaries, totals, and status text are available to
`text_visible`, `visible` and `gone`. For suite assertions `text_visible` matches
substrings in the public map. Prefer `element_text` for an exact status and
`element_value` for an exact input comparison. Field comparisons report lengths
and equality. Typed `fill` and `select` actions prove the value privately.

Dense pages can be read progressively instead of placing the whole map in an
agent's context. First request a compact semantic structure:

```bash
./node_modules/.bin/browsey page <session-id> --input '{"detail":"structure"}' --json
```

Then drill into one returned container by role, accessible name, and occurrence:

```bash
./node_modules/.bin/browsey page <session-id> --input '{
  "within": {
    "role": "region",
    "name": "Available tee times",
    "occurrence": 1
  }
}' --json
```

Selective maps return an explicit semantic `scope`, match count, and
completeness/truncation fields. They never present one subtree as the whole
page. Active accessible dialogs are placed first within bounded maps so modal
controls are not crowded out by the inactive background.

### Multi-argument commands

For any command that takes more than one argument (`fill`, `click`, `press`,
`wait-for-text`, …), use the explicit `command` array form — the array is the
whole argv, verb included:

```json
{ "command": ["fill", "#email", "user@example.com"] }
```

Named verbs also accept positional arrays such as `{ "fill": ["#email", "user@example.com"] }`. Older full-argv arrays remain supported.

### Environment variables

Any string value anywhere in a suite may reference an environment variable
with `${VAR}` — handy for keeping credentials and per-environment config out
of the committed JSON:

```json
{ "command": ["fill", "#password-field", "${APP_TEST_PASSWORD}"] }
```

`${VAR}` is replaced with `process.env.VAR` at parse time; a suite referencing
a variable that isn't set **fails fast** (exit 2) naming the missing
variable(s), rather than silently running with a blank value. Write `$${VAR}`
to emit a literal `${VAR}` without interpolating it.

To assert on text that includes ordinary typed input, add `"secret": false` to
that command step, or inside the `action` of an action step.

## Driving the browser (runtime)

Suites verify; the typed **action rail** drives routine mutations and proves
their outcome. The lower-level command rail remains available for explicit
escape-hatch work. Beyond `verify`, Browsey exposes both rails so a product can
use it as a runtime browser-automation tool (in place of a hosted browser
tool). Three ways in:

- **CLI** — `session`, `page`, `action`, `command`, `screenshot`, and `batch`
  commands
  provide the complete direct-agent loop without a separately managed service.
- **Library** — `import { BrowseyClient } from "browsey"`: `start_session`,
  `run_action`, `run_command`, `screenshot`, `run_batch`, `batch_status`,
  `page_map`, `run_prompt`, `stop_session`.
- **HTTP service** — `browsey serve` exposes those same primitives over HTTP for
  non-Node consumers, behind Bearer auth (`BROWSEY_API_KEY`).

For the managed Railway HTTP service, the repository `Dockerfile` pins the
Playwright image to the same version as `package-lock.json`. Attach a volume at
`/data`, set `BROWSEY_ARTIFACT_ROOT=/data` and `RAILWAY_RUN_UID=0`, and keep the
service on Railway's private network. The startup script initializes the
root-owned volume and then runs Browsey and Chromium as `pwuser`. Every HTTP
route, including `/health`, requires the bearer key, so verify it with an
authenticated smoke rather than an unauthenticated platform health check.

The consuming agent drives the command rail directly. Optionally, `run_prompt`
adds a **bring-your-own-model brain** (goal in, receipt out) that loops
`page_map → decide → run_command` for you — the model is injected, so you point
it at OpenRouter or any OpenAI-compatible endpoint; Browsey ships no model of
its own.

Read `task_succeeded` in the context of the operation that returned it. For `run_prompt` it means the model chose `done`. For a command without a postcondition it means the driver reported success. Legacy command targets can match a substring. For a delivery decision, use `verify` with exact expectations and test the failure case. An exact check for a confirmation message establishes that it appeared. A claim that a save persisted also needs a fresh read.

When `browsey serve` hosts that optional brain,
`BROWSEY_BRAIN_MAX_TOKENS` sets its validated completion-token limit. A model
response stopped for length returns `brain_reply_truncated` with retry guidance
instead of being mislabeled as invalid JSON.

See [`skills/browsey/references/driving.md`](../skills/browsey/references/driving.md)
for the full rail, the HTTP routes, the `run_prompt` brain contract, and a
Python example.
