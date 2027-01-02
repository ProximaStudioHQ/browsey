# Driving the Browser (Runtime Automation)

This is the **runtime** rail: how a product *drives a real browser* through
Browsey — distinct from the verification rail (`browsey verify`, which runs
`*.suite.json` checks against a build). Same engine, different consumer:
verification asks "did this build behave?"; driving asks "go do this in a live
browser right now."

Browsey stays **general-purpose**. It exposes browser *primitives* and one
goal-driven loop. Your product keeps its own tool schemas, user policy, and
fallbacks (e.g. a hosted tool like Composio) on its side of the boundary —
Browsey does not encode your product's decisions. See `SKILL.md` and the
product boundary for the framing: Browsey is the reusable core, not any one
consumer's shape.

Commands below use the pinned project-local installation:
`./node_modules/.bin/browsey <args>`. A shared agent installation may
substitute the shorter `browsey <args>` command. Never use `npx browsey`.

## The primitive rail

The Browsey client exposes the same provider-neutral contract over every
supported runtime:

```
start_session(input)  ->  open a browser session (optionally at a target URL)
run_action(input)     ->  run one typed mutation and prove its outcome
run_command(input)    ->  drive it with agent-browser verbs (open, click,
                          fill, find, wait, screenshot, ...)
page_map(input)       ->  a compact, redacted map of the current page
                          (url, visible text, actionable elements with @refs)
screenshot(input)     ->  capture typed, size-bounded image evidence
run_batch(input)      ->  execute one bounded, proved item collection with a
                          durable per-item ledger
batch_status(input)   ->  inspect that ledger by its opaque ID
stop_session(input)   ->  end the session
```

### Direct-agent CLI

The default local path is sessionful and starts its private runtime
automatically; do not start a separate service or call Agent Browser directly:

```sh
./node_modules/.bin/browsey session start https://example.com --json
./node_modules/.bin/browsey page <session-id> --json
./node_modules/.bin/browsey action <session-id> --input - --json
./node_modules/.bin/browsey command <session-id> --json -- get title
./node_modules/.bin/browsey screenshot <session-id> --json
./node_modules/.bin/browsey batch run <session-id> --input plan.json --json
./node_modules/.bin/browsey batch status <ledger-id> --json
./node_modules/.bin/browsey session status <session-id> --json
./node_modules/.bin/browsey session stop <session-id> --json
```

`action --input -` reads one JSON object from stdin, which is preferred for
credentials and other sensitive values. `command` accepts only Browsey's closed
browser-control vocabulary; session/provider override flags, code evaluation,
filesystem operations, and credential/state export commands are rejected.
`session list` reports locally tracked routes. Always stop sessions in cleanup;
idle and hard leases are only a crash backstop.

Use `browsey --home /absolute/path` before the command name to select the runtime directory. Keep that path, the installation and the artifact root stable through cleanup. A local runtime can retire after one minute without sessions, requests or connections. Stop each session explicitly. Run `browsey doctor` with the same home if startup fails. Use `self-test --json` to prove a browser can actually start.

For an exploratory read, `command <session-id> --lean --json -- get title` omits console and network capture. Only `get` and `is` without a postcondition support this option. Treat `watched: false` as missing coverage. Use the normal path for a check that depends on either channel.

To inspect mobile behavior in the local provider, start a new session with its own viewport. The profile applies before the first page request.

```sh
./node_modules/.bin/browsey session start --json --input '{
  "url":"http://localhost:3000","viewport":{"width":390,"height":844},
  "emulation":{"deviceScaleFactor":2,"isMobile":true,"hasTouch":true,"reducedMotion":"reduce"}
}'
```

Add `userAgent` inside `emulation` when the server varies its response by browser. Check that the app declares a mobile viewport. Start another session to change an emulated viewport. For a normal desktop session, resize with `command <session-id> --json -- set viewport 390 844`.

Use a fresh `page_map.elements` entry to build the typed target. For example, `{"ref":"e24","role":"button","label":"Save"}` becomes `{"ref":"e24","role":"button","name":"Save"}`. The role and name prevent an old ref from selecting an unrelated control. If there is no match, Browsey retries for up to five seconds within the action deadline. A matching control that is still disabled can use the full deadline. For controls inside a same-origin iframe, inspect `frame_path` and use the inner control’s own ref. For a read in a suite, use `{"element_text":{"frame":"#editor","selector":".saved","equals":"Draft"}}`.

Native summaries may have no ref. In `page_map.content`, look for `role: "disclosuretriangle"` and the observed `expanded` flag. A suite can prove the state directly. For one disclosure use `{"click":"summary","expect":{"element_count":{"selector":"details[open]","equals":1}}}`. Click again and expect zero for the closed state. Scope both selectors to the intended panel when there are multiple disclosures.

For a local typed click, Browsey can detect a covering element before dispatch when a button or link’s resolved box is unique in the pointer hit stack. The check skips frames and ambiguous geometry. For a raw CSS click, `evidence.pointer.on_target` reports whether the observed pointer press reached the selected element or a child. A missing observation is inconclusive. Always verify the outcome. For a long press, use `mouse down --target "#hold"` followed by `mouse up`. Hover alone leaves the low-level mouse coordinates unchanged. For a named link use `find role link hover --name Product`.

After a form submission, text reads and page maps mask lines containing a submitted value. A multiline value can cause a whole observation to be masked. Verify an independent result such as the saved record after reopening. Inspect `session status` for the last observed URL without credentials, query or fragment. Refresh `page` after asynchronous navigation. If a command times out, check whether the change took effect before repeating it.

The defaults are five idle minutes and thirty total minutes. A caller that
expects a longer workflow can choose bounded leases for that one session:

```sh
./node_modules/.bin/browsey session start https://example.com \
  --idle-lease-ms 900000 \
  --hard-lease-ms 3600000 \
  --json
```

The same policy is available on `POST /sessions` as
`{"url":"https://example.com","lease":{"idle_ms":900000,"hard_ms":3600000}}`.
Only those two integer fields are accepted. Built-in ceilings are one day idle
and seven days total; managed-runtime operators may lower them with
`BROWSEY_SESSION_MAX_IDLE_MS` and `BROWSEY_SESSION_MAX_HARD_MS`. Provider
lifetimes remain an independent upper bound. If Browsey itself reaps an expired
session, the next `session_expired` receipt can carry its last safely observed
HTTP(S) `current_url` plus a restart hint. This is bounded best-effort metadata,
not reconnectable browser state.

Prefer `run_action` for routine state changes. It accepts `navigate`, `click`,
`fill`, `select`, `check`, and `uncheck`; resolves non-navigation targets by
portable role + accessible name; serializes the whole transaction per session;
and returns `ok: true` only after required proof passes. `click` requires a
caller postcondition because dispatch alone cannot prove its effect:

```js
const receipt = await client.run_action({
  session_id,
  action: {
    type: "click",
    target: { role: "button", name: "Save" },
  },
  postcondition: { kind: "text_visible", text: "Saved" },
  timeout_ms: 30_000,
});
```

The returned `action` summary distinguishes resolution, actionability,
dispatch certainty, proof, and observed effects. One total deadline covers
queueing through proof; Browsey never blindly retries after uncertain dispatch.

`run_command` takes `{ session_id, command: [...] }`, where `command` is an
agent-browser argv array (`["open","https://example.com"]`,
`["find","text","Sign in","click"]`, `["fill","@e3","user@example.com"]`).
`page_map` is how a caller (or the brain) sees the page between actions; prefer
the element `@refs` it returns over brittle CSS selectors.

For `run_action` and `run_command`, a visibility postcondition can check a
specific element, e.g. `{ kind: "visible", target: '[data-mode="fast"]' }`.
Targets starting with `#`, `.`, `[` or a tag followed by `[` use CSS. Prefix other
selectors with `css=`, e.g. `css=button.active`. In the current document,
`visible` requires at least one match with a nonempty box and visible CSS
visibility. `gone` requires no visible matches. An invalid selector fails
observation. Use `text_visible` to check words on the page.

Receipts are **boundary-redacted**: Browsey removes known secret-bearing fields
and command arguments such as passwords, headers, storage state, and CDP URLs.
Page text and screenshots can still contain application or user data, so treat
evidence as sensitive unless the target application is known to be public.

A typed value counts as a secret: for the rest of the session, any page text,
URL, or name of a button or field that contains it comes back as
`[redacted-command-value]`, and Browsey's logs leave it out. When the value is
ordinary input, such as a search word or a chat message whose result you need to
read, say so on that step: `"secret": false` in a `fill` or `select` action or
in the `run_command` body, or `--not-secret` on the CLI `command`. Never do this
for passwords, codes, tokens or card details. A value that was typed as a secret
earlier in the session stays hidden. Browsey ignores the mark while a password,
one-time code or card field on the page holds text, but it can't check frames
from another site.

`screenshot` preserves the old no-option capture and also accepts typed
`detail` (`low`, `standard`, `high`), viewport/element/region/full-page target,
PNG/JPEG format, JPEG quality, and annotation controls. Detail is a
post-capture pixel budget: it never changes the viewport or upscales. Receipts
return an opaque evidence ID and bounded image metadata. The CLI also reports
`evidence.screenshot.local_path` when it confirms the file in its local store.
For a local copy use `screenshot <session-id> --out ./first-look.png --json`. The CLI checks the indexed bytes before writing a new file and refuses to overwrite an existing one.
The runtime routing directory follows `BROWSEY_HOME`, and so does artifact storage
unless `BROWSEY_ARTIFACT_ROOT` is set. Both default to `~/.browsey`. Session status and list
show the starting and last observed URLs without the query or fragment. SDK callers may read bytes from a readable artifact store;
HTTP callers use authenticated `GET /evidence/:id`.

### Captured discovery and deterministic Recipes

Pass `--capture <capture-id>` to every command in one complete session to
journal the safe public result of each operation. Create/finalize the journal
with the `capture start|finish` command, then use `recipe promote` with an
explicit extraction and output contract. Promotion is all-or-nothing.

Recipe v1 supports only:

- literal `navigate`;
- exact role/name `follow_link` with a passed URL postcondition;
- bounded `extract_page_map` from an explicitly complete observation.

After promotion, `recipe validate` replays the exact candidate digest.
`recipe activate` requires that successful validation and a compare-and-swap
expected active version. Normal `recipe replay` resolves only the active
version. Healthy replay has no model seam. Drift in a declared target or
output proof returns `repair_required`, null output, and bounded evidence.

Recipe schema v2 adds only optional bounded entry guards, checked after session
start and before node zero. Local/Steel selector guards use a fixed direct-DOM
inspection; Browsey never treats accessibility-snapshot absence as proof that a
CSS selector is gone. Recipe v1 remains valid and immutable.

Recipe schema v3 makes literal read-only Recipes reusable with explicit typed
URL inputs:

```bash
./node_modules/.bin/browsey recipe inspect <recipe-id> --version <n> --eligible-inputs --json
./node_modules/.bin/browsey recipe derive <recipe-id> <n> --input derive.json --json
./node_modules/.bin/browsey recipe validate <recipe-id> <candidate-n> --input inputs.json --json
./node_modules/.bin/browsey recipe activate <recipe-id> <candidate-n> --input activation.json --json
./node_modules/.bin/browsey recipe replay <recipe-id> --input inputs.json --json
./node_modules/.bin/browsey recipe tool <recipe-id> [--version <n>] --json
```

Minimal `derive.json` structure (run `browsey recipe derive --help` for full details):

```json
{
  "tool": { "name": "tool_slug", "title": "Title", "description": "What it collects." },
  "network_policy": { "allow_private_networks": true },
  "bindings": [
    {
      "slot_id": "<slot_id from recipe inspect --eligible-inputs>",
      "codec": "slug_v1",
      "input": { "name": "param", "title": "Param", "description": "...", "schema": { "type": "string" } }
    }
  ]
}
```

Include `"network_policy": { "allow_private_networks": true }` only for Local development Recipes targeting loopback or private addresses; omit or keep `false` for public sites.

Eligible inputs are limited to whole path segments, query values, and
structured fragment-query values. Derivation is explicit: the caller selects
a stable slot ID and supplies the input name, title, description, closed JSON
Schema, and one Browsey codec. Inputs never alter the origin, route skeleton,
parameter names, selectors, actions, proofs, extraction, output schema, or
code. The generated tool definition is transport-neutral; the CLI, HTTP, and a
future MCP adapter expose the same immutable semantics.

V3 activation needs one successful validation whose canonical input set
differs from the captured baseline. The private store uses keyed commitments
instead of persisting raw values. Healthy replay remains zero-model. Local and
Steel install an exact Agent Browser host allowlist and preflight resolved
addresses. A derive spec may add exact fixed resource hosts for required
CDN/API/WebSocket dependencies; inputs cannot change them. Private and metadata
destinations are denied unless a Local-only development Recipe explicitly opts
in.

Recipe v4 covers exact native GET filters that cannot be represented as a
stable v3 URL. Local and Steel arm an active CDP-level policy before target
navigation, allow only bodyless GET/HEAD/OPTIONS to declared exact hosts,
block WebSockets, and discard profile changes. V4 exposes only typed field,
select, checkbox, GET-submit, and bounded result-wait nodes; its GET-form
inspection also refuses submit buttons whose present `formmethod`,
`formaction`, or `formenctype` attributes would override the proved GET.
Promotion maps every captured action explicitly and requires complete,
unviolated cleanup attestation. Output is null on any disagreement; guard
loss after submit is `effect_uncertain` and must not be automatically retried.

Recipe v5 covers proved read-only clicks of one exact semantic button (role
plus accessible name; never selectors, refs, coordinates, or scripts) behind
the same guard. A one-click node requires a closed observable result proof; a
bounded repeat node covers the generic Show-more shape — fresh target
resolution before every iteration, one typed proved click at a time, strictly
monotonic semantic progress after each click, an explicit `target_gone`
terminal that can hold only after at least one proved click, and a strict
`max_clicks` bound. Form-submitting buttons are refused before dispatch; a
target already gone before any click, reaching the bound with the button
still present, missing progress, drift, and ambiguity all fail closed with
null output. Promotion to v5 requires the same guarded capture and explicit
declaration — captured proved clicks are evidence, never an implied grant,
and a bounded repeat covers extra captured clicks only between its mapped
click and the next explicitly mapped interaction.

Guarded capture start can carry its closed provider input on stdin:

```sh
printf '%s' '{"url":"https://example.com/search","profile_writeback":false,"network_policy":{"mode":"protocol_read_only_v1","allowed_hosts":["example.com"],"allow_private_networks":false}}' \
  | ./node_modules/.bin/browsey session start --input - --capture <capture-id> --json
```

### Bounded repeated actions

Use `run_batch` when one current page contains a bounded visible collection and
the same proved click should run once per item. A Batch Plan declares entry
guards, a collection selector and stable item key, one or more click steps with
required postconditions, and bounded execution/pacing policy.

Browsey discovers at most 100 items, derives ledger-scoped opaque IDs, writes a
`dispatching` checkpoint before each mutation, and stores only bounded status
and proof summaries under `~/.browsey/batches/`. Confirmed items skip on replay
of the same `run_key` and plan digest. Transport ambiguity after dispatch
becomes `uncertain` and blocks automatic replay; retryable failures are limited
and never turn a partial run into success. The overall deadline covers
queueing, ledger-lock acquisition, browser work, and pacing.

The optional `paced_pointer` strategy adds bounded timing and curved pointer
movement without changing click semantics or claiming stealth. This is a
linear micro-batch primitive, not a workflow/DAG engine: it does not infer
plans, repair drift, reconcile uncertain mutations, or promote a demonstration
automatically. Firecrawl reports batch unsupported until its fixed helper path
has equivalent proof.

### Provider choice: local vs Steel

- **`local`** (default) drives local Chromium. It can reach `localhost`, so it
  is the right choice for driving your own app or an internal target.
- **`steel`** drives a **hosted, remote** Steel session — cloud Chromium on the
  **public web only** (it cannot see your `localhost`). Reach for it when the
  target is a public site, or when you need Steel's residential proxy /
  captcha-solving to survive bot defenses. Requires `STEEL_API_KEY`; optional
  `STEEL_USE_PROXY` / `STEEL_SOLVE_CAPTCHA`.

## `run_prompt` — the brain (goal in, receipt out)

**The primitive rail above is the simple default.** The common way to drive
Browsey is for the consuming agent to read `page_map`, issue `run_action` for
proved mutations, and use `run_command` only when the typed rail does not cover
the required operation — no Browsey-side LLM, no extra key. `run_prompt` and
its brain are **optional**: a convenience for when you would rather hand Browsey a
goal and let a **bring-your-own-model** brain run the loop. Browsey never requires
a brain or any LLM.

`run_prompt` is the Browsey-owned loop: give it a goal, it reads `page_map`,
issues `run_command`s, and repeats until the goal is met — over **any** session,
Steel included. It is provider-agnostic and lives at the client layer.

```
run_prompt({ session_id, goal, max_steps = 12, allowed_commands? }, { brain })
```

**Core stays LLM-free — you inject the brain.** Browsey owns the *harness* (the
loop, the tool schema over `run_command`, `page_map` formatting, stop
conditions, challenge handling) and delegates only token generation to a
`brain` function you pass via the call **context**:

```
brain(state) -> decision
  state    = { goal, page, history, step, max_steps }   // history is redacted
  decision = { action: "command", command: [...] }
           | { action: "done", summary }
           | { action: "give_up", reason }
```

- No `brain` in the context → `run_prompt` returns a clean **`brain_required`**
  receipt. It never silently degrades.
- `max_steps` (default 12) bounds the loop; exhausting it fails with
  `prompt_step_budget_exhausted` and a retry hint.
- `allowed_commands` optionally restricts the leading verb the brain may use, on
  top of the always-on command safety validation.

### The optional OpenAI-compatible brain (bring your own model)

A convenience factory ships as an **optional** `browsey/brain` export. It talks to
any **OpenAI-compatible** `/chat/completions` endpoint via `fetch` — **no SDK**,
and **no baked-in model** (provider flexibility is the point). It defaults to
OpenRouter, so a single key reaches Anthropic, OpenAI, and many others; point
`baseURL` at any other OpenAI-compatible endpoint to switch providers.

```js
import { createBrowsey } from "browsey";
import { createOpenAICompatibleBrain } from "browsey/brain";

const client = createBrowsey({ /* adapter */ });
const brain = createOpenAICompatibleBrain({
  apiKey: process.env.OPENROUTER_API_KEY,
  model: "anthropic/claude-3.5-sonnet", // or "openai/gpt-4o", etc. — required, no default
  // baseURL defaults to https://openrouter.ai/api/v1; override for another endpoint
});

const receipt = await client.run_prompt(
  { session_id, goal: "Find the pricing page and report the Pro tier price" },
  { brain },
);
```

Or inject your own `brain(state)` — any function matching the contract works.

### Outcomes: blocked / human handoff

Some flows hit a wall a bot should not fight: a captcha, an MFA prompt, an email
verification. When a challenge surfaces, the loop **yields** rather than
looping against it. The receipt comes back with `status: "blocked"`,
`human_required: true`, and a `challenge` describing what is blocking. (On
Steel, the proxy/captcha options may auto-solve some of these before they ever
surface.) Treat `blocked` plus `human_required` as a hand-off signal, not a
failure to retry.

The receipt shape:

```
{ ok, operation: "run_prompt", session_id, action_id, trace_id, provider,
  status: "succeeded" | "failed" | "blocked", label, current_url, summary,
  steps: [{ step, command, label, status, current_url }...],   // redacted
  evidence, challenge, human_required, retry_hint, error }
```

## The HTTP surface (for non-Node consumers)

A Python (or any-language) consumer talks to Browsey over HTTP. Start it with
the `serve` command; it wraps **one** `BrowseyClient` behind a small JSON API.
The responses are the same raw, already-redacted receipts.

```
./node_modules/.bin/browsey serve [--provider <local|steel>] [--port <n>] [--host <addr>] [--insecure]
```

Environment:

- `BROWSEY_API_KEY` — the bearer token every request must send
  (`Authorization: Bearer <key>`). **Required** — the server refuses to start
  without it unless you pass `--insecure` (a loopback-only dev escape hatch;
  never expose a keyless port).
- `BROWSEY_BRAIN_API_KEY` (or `OPENROUTER_API_KEY` as a fallback) **and**
  `BROWSEY_BRAIN_MODEL` — set **both** to wire the optional OpenAI-compatible
  brain so `/prompt` works out of the box. `BROWSEY_BRAIN_BASE_URL` overrides the
  endpoint (default OpenRouter, `https://openrouter.ai/api/v1`).
  `BROWSEY_BRAIN_MAX_TOKENS` sets a validated completion-token limit; a provider
  length stop returns `brain_reply_truncated` instead of a false invalid-JSON
  diagnosis. All optional;
  with no brain wired, `/prompt` returns a clean `brain_required` receipt.
- `PORT` — default port when `--port` is omitted (else 3000). Host defaults to
  `127.0.0.1`.

Routes (JSON except authenticated evidence bytes; session-scoped `:id` paths
supply `session_id`):

| Method | Path | Maps to |
|---|---|---|
| `GET` | `/health` | `{ ok, version }` |
| `GET` | `/capabilities` | `client.capabilities()` |
| `GET` | `/sessions` | lifecycle status for tracked sessions |
| `GET` | `/sessions/:id` | lifecycle status for one tracked session |
| `POST` | `/sessions` | `start_session` (body is the input) |
| `POST` | `/sessions/:id/action` | `run_action` (body `{ action, postcondition?, timeout_ms? }`) |
| `POST` | `/sessions/:id/command` | `run_command` (body `{ command:[...] }`) |
| `POST` | `/sessions/:id/page_map` | `page_map` |
| `POST` | `/sessions/:id/screenshot` | typed `screenshot` |
| `POST` | `/sessions/:id/batches` | `run_batch` |
| `POST` | `/sessions/:id/prompt` | `run_prompt` (body `{ goal, max_steps? }`) |
| `DELETE` | `/sessions/:id` | `stop_session` |
| `GET` | `/batches/:id` | `batch_status` |
| `GET` | `/evidence/:id` | authenticated binary evidence |

Capture and Recipe routes are also enabled by `browsey serve`:

| Method | Path | Maps to |
|---|---|---|
| `POST` | `/captures` | start capture |
| `GET` / `DELETE` | `/captures/:id` | inspect/delete capture |
| `POST` | `/captures/:id/finish` | finalize capture |
| `POST` | `/recipes/promote` | promote finalized capture |
| `GET` | `/recipes` | list Recipes |
| `GET` | `/recipes/:id[/versions/:n]` | inspect active/exact version |
| `GET` | `/recipes/:id/versions/:n/eligible-inputs` | list safe derivation slots |
| `POST` | `/recipes/:id/versions/:n/derive` | derive a parameterized candidate |
| `GET` | `/recipes/:id[/versions/:n]/tool` | generate the Recipe tool contract |
| `POST` | `/recipes/:id/versions/:n/validate` | replay and record validation |
| `POST` | `/recipes/:id/versions/:n/activate` | activate candidate |
| `POST` | `/recipes/:id/replay` | replay active version |
| `POST` | `/recipes/:id/versions/:n/rollback` | validated rollback |
| `POST` | `/recipes/:id/retire` | retire active version |

The server logs one request line per call (method, path, status, ms) and
**never** logs headers or bodies, so bearer tokens and receipt contents stay out
of service logs. The JSON response remains application data and should be
handled accordingly.

### Python: start → prompt → stop

```python
import os, requests

BASE = "http://127.0.0.1:3000"
HEADERS = {"Authorization": f"Bearer {os.environ['BROWSEY_API_KEY']}"}

# 1. Open a session.
start = requests.post(f"{BASE}/sessions",
                      json={"url": "https://example.com"},
                      headers=HEADERS).json()
sid = start["session_id"]

try:
    # 2. Drive it with a goal (the server's configured brain runs the loop).
    result = requests.post(f"{BASE}/sessions/{sid}/prompt",
                           json={"goal": "Find the pricing page and report the Pro price",
                                 "max_steps": 8},
                           headers=HEADERS).json()

    if result["status"] == "blocked":
        # A captcha / MFA / verification surfaced — hand off, don't retry.
        handle_challenge(result["challenge"])
    elif result["ok"]:
        print(result["summary"])
finally:
    # 3. Always stop the session.
    requests.delete(f"{BASE}/sessions/{sid}", headers=HEADERS)
```

An HTTP `200` means the request was handled; the **domain outcome** lives in the
receipt (`ok`, `status`, `label`). Transport-level errors use small structured
JSON: `401` (missing/bad bearer), `400` (malformed body), `404` (unknown route),
`405` (wrong method).

## Embedding the server in a Node process

Node consumers can skip the CLI and mount the server directly:

```js
import { createBrowsey } from "browsey";
import { createHttpServer } from "browsey/http";

const client = createBrowsey({ /* adapter */ });
const server = createHttpServer({ client, apiKey: process.env.BROWSEY_API_KEY /*, brain */ });
server.listen(3000, "127.0.0.1");
```

## Where the boundary sits

Keep on **your** side: the tool schemas you expose to your own agent, your user
policy (what a given user is allowed to drive), your product-specific fallbacks
(hand off to a hosted browser tool, ask the user, etc.). Browsey gives you the
primitives and the loop; it does not decide your product's behavior. That
separation is what lets one Browsey serve many consumers.

## Recipe boundary

Recipes do not compile arbitrary `run_prompt` output or general browser
programs. The opt-in capture journal records every operation, but promotion
accepts only the restricted read-only Recipe v1 vocabulary above. This is what
keeps healthy replay deterministic, provider-neutral, and honestly provable.
