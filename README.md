# Browsey

Browsey helps coding agents check frontend changes in a real browser. An
agent can turn a user flow into a JSON suite, rerun it without a model and
inspect the evidence when a check fails. The same browser controls support
exploring a page while writing the suite.

A project records the expected behavior in a JSON suite. Browsey performs each action once and checks the result. A coding agent can use the evidence to decide whether to proceed, investigate or stop.

| Task | Interface | What counts as success |
| --- | --- | --- |
| Discover how the UI behaves | `session`, `page`, `action` and `screenshot` | An observed browser state or a typed action's declared result |
| Guard a feature after a code change | `verify` | The declared checks pass, monitoring covers the run and cleanup succeeds |
| Repeat supported read-only data collection | `recipe` | A validated procedure produces its declared output within the Recipe policy |

## Try it without changing your project

## Would your tests catch a save that disappears?

**Release candidate.** From this checkout with dependencies and Chromium installed, run
`./bin/browsey benchmark --json`. The earlier v1.8.0 tag predates this command.

One [verification suite](skills/browsey/examples/profile-save/profile.suite.json)
turns on a weekly digest, clicks Save and opens a fresh profile. Three local
versions return HTTP 200 and show “Saved”. One discards the change. A
confirmation-only check would accept all three. The fresh read has to catch
the lost update and still pass after the form layout changes.

Run without `--json` for a readable comparison. With JSON, compare
`confirmation_only_passed` with `suite_passed` for each version. Open the
temporary PNG at `screenshot_path` to see the failed read. The saved test
explicitly asks for that read. Browsey cannot infer what should persist.

**Copy this for your agent to evaluate Browsey before adopting it**

```text
Would Browsey catch a bug our current tests would miss? Evaluate it without
changing this project, installing anything here or uploading project data.
Use a disposable Browsey checkout of this revision. Follow only “Evaluate
first” in AGENTS-SETUP.md. Inspect the actual browser evidence. Then trace
one real action in this project from a user’s click to the test that checks
its outcome. Cite files. Tell me whether to try Browsey, extend our current
tests, or skip it. Stop before setup.
```

## Standalone trial

The standalone preview includes the CLI, Node, its dependencies and a headless browser. You can try it without Git, npm or an application checkout. Start with the [agent prompt and download check](skills/browsey/references/standalone.md). Verify the archive against the approved build before extraction. If the source is uncertain or macOS blocks launch, stop and keep protections enabled.

| From the extracted folder | Try the sample | Keep the CLI for your account |
| --- | --- | --- |
| macOS | Open **Try Browsey.command** | Open **Install Browsey.command** |
| Linux | `./browsey demo` | `./browsey install` |

The sample submits the same order twice against separate disposable apps. Both show “Approval submitted”. Browsey confirms the successful save survives reload. It catches the HTTP 503 on the other app and records a screenshot of the order still pending. The installer runs this test on its copy before activating it. To use it in an app, run `~/.local/bin/browsey setup` in the app folder. No shell edits or global npm packages are needed.

Once verified, agents can use `./browsey demo --json` or `./browsey install --json`. See [standalone setup](skills/browsey/references/standalone.md) for Linux requirements, cloud workspaces and removal. These are internal builds. macOS signing and notarization are pending. Existing WSL users can try a Linux build inside WSL. Native Windows is unsupported.

## Set up a local project with npm

Use macOS or Linux, Node.js 20.9+ and npm. In the application root, install the reviewed candidate and run setup in one paste. This preview needs repository access. Replace `COMMIT_SHA` with the full approved commit ID.

```sh
npm install -D github:yusuf-jkhan1/browsey#COMMIT_SHA && ./node_modules/.bin/browsey setup
```

Already have the dependency in your lockfile? Run `npm ci && ./node_modules/.bin/browsey setup`. If you received a reviewed archive instead, use `npm install -D ./vendor/browsey-1.8.0.tgz && ./node_modules/.bin/browsey setup`. Keep private archives in authorized projects.

Setup creates or reuses `.browsey/config.json`. It launches an existing browser first and downloads pinned Chromium only if automatic discovery reports Chrome missing. It fills and saves a form on a disposable local page, checks the result, captures a screenshot and confirms cleanup. **Ready** means the tool works. Your app still needs its own test.

Give your agent this prompt after setup.

```text
Follow node_modules/browsey/AGENTS-SETUP.md from step 2. Pick one important flow in this app. Write a repeatable suite and demonstrate that it passes on working behavior and fails for the right reason on a controlled fault. Restore test data and report the evidence.
```

- `setup --json` returns a readiness receipt. `setup --no-download` allows only existing browsers. `doctor` remains a read-only launch diagnostic. An explicit `AGENT_BROWSER_EXECUTABLE_PATH` takes precedence. Minimal Linux images need the Chromium system libraries. Setup never runs sudo.
- Keep the lockfile, manifest, marker and suites together. No global installation or npm script is required. Never use `npx browsey`. It can fetch an unrelated package when the local dependency is absent.
- Prefer to keep browsers off the developer machine? Use [GitHub Actions](skills/browsey/references/github-actions.md) below and skip local setup.

<!-- x-release-please-start-version -->
The [v1.8.0 release](https://github.com/yusuf-jkhan1/browsey/blob/v1.8.0/AGENTS-SETUP.md) predates setup and the candidate verification features. The preview still shares its version number. Use the commit or archive digest to identify the build.
<!-- x-release-please-end -->

## Verify pull requests on GitHub Actions

The candidate includes a [workflow template](examples/github-actions-verify.yml) and a [setup guide](skills/browsey/references/github-actions.md) for GitHub-hosted Ubuntu. A developer can push a change without installing or running Chromium locally. The job starts the project's disposable app, waits for readiness, runs the suites serially and stops the app. A newer commit cancels stale work for that pull request.

After installing a locked candidate dependency and building the app, the workflow uses the action packed with that dependency.

```yaml
- uses: ./node_modules/browsey/github-action
  with:
    start-script: start:verify
    app-url: http://127.0.0.1:3000
    ready-path: /healthz
    suites: verify
    expected-suites: '2'
```

Here the project expects two suites. Changing that count requires an explicit update. The job summary shows the result, coverage, cleanup and failed checks. Detailed failure uploads are off by default. With synthetic fixtures, set `upload-failure: 'true'` to keep a one-day portable report with masked screenshots and event evidence.

## Try the frontend verification candidate

The example opens an order dialog, moves focus with Tab, clicks Approve, checks the POST and rendered state, then reloads. Both API versions display **Approval submitted**. One returns 503 and leaves the order pending. The same suite must accept one and reject the other. A second suite cancels with Escape and checks that no POST occurred.

From this source checkout with Node 20.9+ and npm, run the following commands. All test traffic targets disposable loopback fixtures.

```sh
npm ci
./node_modules/.bin/playwright-core install chromium
./bin/browsey doctor
BROWSEY_LOCAL_E2E=1 node --test --test-concurrency=1 test/verify/*live*.test.mjs
```

The [Chromium job](.github/workflows/check.yml) runs `npm run test:browser` separately from `npm run check`. It includes verification, actions, daemon shutdown, local-provider lifecycle and Recipe tests. A skipped local case fails this job. For a walkthrough run `node skills/browsey/examples/order-status/server.mjs --broken` and use the printed command with `./bin/browsey`. The relevant failure fields look like this.

```json
{
  "operation": "click",
  "ok": false,
  "phase": "assertion",
  "execution": "completed"
}
```

The click ran. Open the step’s `details` file to see the observed POST status, unmatched field proof, expected “Approved” and observed “Pending”. Check the screenshot before investigating the app. A failed check after dispatch can require reconciliation before retrying.

Use `--brief --require-outcome` for agent loops and `--json` for full receipts. The outcome flag requires an independent check in `expect` at or after the last potentially mutating step, or a final page or project check at suite scope. Put request proof on the step that triggers it. A suite-wide request could match the initial page load. A typed click’s own proof, a URL fragment, timing or substring match alone cannot satisfy it. Legacy command-only suites report `outcome_declared: false`. The `observation` file records query-free HTTP timings, statuses, failures and console issues on both successful and failed browser runs. Assertions can still be too weak. The [authoring procedure](skills/browsey/references/authoring.md) covers acceptance cases, fixture lifecycle, negative controls and review.

[Approval suite](skills/browsey/examples/order-status/order.suite.json) · [Cancellation suite](skills/browsey/examples/order-status/cancel.suite.json) · [Viewport matrix](skills/browsey/examples/order-status/matrix.mjs) · [Assertions and limits](skills/browsey/references/assertions.md) · [Implementation map](src/verify/AGENTS.md)

Local Chromium is the default. Steel is a hosted browser for reachable sites. The automated verification lane exercises local Chromium. Steel's attachment contract has test doubles, and requires a separate live check with credentials. The library also ships a Firecrawl adapter for non-sessionful workflows.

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

- **Suite-level `expect`** can check the final DOM, slowest action or session-wide request and console evidence. The observer covers a single page's browser-reported HTTP(S) traffic. Popups, service workers, lost events, overflow and unfinished requests can invalidate coverage. WebSocket messages and future timers are outside the window.
- **Step `expect`** takes one assertion or an array. `text_visible`,
  `url_contains`, `visible`, `gone`, `checked`, and others map a bare value
  to their primary arg (`{ "text_visible": "Welcome" }`).
- **Typed action steps** use the same action and proof contract as
  `browsey action`. A click therefore cannot pass merely because the browser
  driver accepted it; its declared outcome must be observed.
- A verification listener attaches before the first navigation and spans typed actions. The result includes per-channel coverage. Lost, truncated or unfinished observation fails the suite.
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

See [`skills/browsey/references/driving.md`](skills/browsey/references/driving.md)
for the full rail, the HTTP routes, the `run_prompt` brain contract, and a
Python example.

## Release policy

Browsey is a private package released from `main` by Release Please. Use
Conventional Commit titles: `feat:` proposes a minor release, `fix:` proposes a
patch, and `!` or a `BREAKING CHANGE:` footer proposes a major release.

Release Please keeps one release PR current. That PR updates `CHANGELOG.md` and
the version in `package.json` and `package-lock.json`; its manifest records the
last released version. Merging the release PR creates the immutable `vX.Y.Z`
tag and GitHub release. The workflow never publishes to npm or installs
packages.
