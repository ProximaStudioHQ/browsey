# Writing assertions

Use an array in a step's `expect` for independent facts about the same action. A top-level `expect` reads the final page and the observation window from the initial document request through the final checks. A step reads events between its start and its proof. A request that finishes late remains in the whole-run evidence. A step can claim a request occurred only if it began in that step.

## Suite contract

A suite requires an HTTP(S) `target` and 1–256 `steps`. Include a `suite` name, `viewport` with integer width and height from 1 to 10000, and one optional `session` containing either `profile_key` or `storage_state`. Use `${VARIABLE}` for an environment value or `$${VARIABLE}` for the literal text. Missing variables are usage errors. Use only trusted suites and test credentials. A suite can make a real write.

A step can contain just `expect`, one `action` with its optional `postcondition` (required for clicks), or one command, alongside `expect`. `{"command":["press","Tab"]}` carries the full argv. `{"fill":["#name","Ada"]}` takes positional arguments. `run` and `command` always take full argv arrays. A command can dispatch without proving a result. `--require-outcome` requires at least one page inspection, exact page-map target, request or project check in `expect` at or after the last potentially mutating step. A final page or project check at suite scope also qualifies. Use a request on the step that sends it to prove a write. A suite-wide `request` includes page load and only qualifies as the sole proof when the suite has no potentially mutating step. A `request` with `count: 0` can prove the absence of traffic within a window. Pair it with a positive check, such as focus returning to the launcher on cancel. Typed postconditions, channel silence, zero matches, substring checks, general page/URL changes and timing alone do not qualify. A setup check followed by an unchecked submit fails this gate. It cannot judge whether a suite states the right criteria. For example, `{"visible":"Approval submitted"}` can prove that a message appeared even when the API returned 503. To verify a successful approval, also check the response and the resulting state.

Typed steps can set `timeout_ms` from 1000 to 120000. A unique `checkpoint` name such as `approval-dialog` requests a masked screenshot and page map after a successful step. A missing checkpoint fails the run. The image is `steps[n].image.ref.path` in full JSON and `steps[n].image` in brief JSON. Use up to 20 checkpoints, 1024 expectations and 128 request assertions per suite.

With a viewport, `emulation` accepts `reducedMotion` (`reduce` or `no-preference`), `deviceScaleFactor` (0.5–4), boolean `hasTouch` and `isMobile`, and a printable `userAgent`. These Chromium settings apply before the initial request. A narrow viewport alone tests responsive layout. Mobile emulation cannot reproduce physical hardware or mobile browser chrome. See the [cancellation suite](../examples/order-status/cancel.suite.json).

## Choosing the evidence

| Assertion | Example argument | What must be observed |
| --- | --- | --- |
| `request` | `{"path":"/api/order/42","method":"POST","status":200}` | One request matches the exact pathname and declared fields. Origin defaults to the target's origin. Supply an explicit HTTP(S) `origin` for an external API. |
| `request` with `field`, `equals` | `{"path":"/api/order/42","field":"order.state","equals":"approved"}` | A matching same-origin JSON response contained that scalar. On failure, `field_matched: false` means absent or unequal, and `null` means no comparison was possible. If `field_unavailable` is `encoded_response` or `cross_origin`, check request metadata and the resulting page state. |
| `request` with `failed` or `max_duration_ms` | `{"path":"/api/order/42","method":"GET","max_duration_ms":300}` | By default at least one matching request must occur. Set `count` for an exact metadata match count, including zero. Every matching path/method must meet the duration budget. `failed:true` matches transport failures and HTTP 400 or above. |
| `no_failed_requests`, `no_console_errors` | Bare kind, or `{"ignore":"^GET https://app[.]test/metrics 503$"}` | No matching HTTP/transport failure, or no warning, error, console assertion, or uncaught exception. An optional regular expression filters known issues after coverage is checked. Use a narrow pattern with a reviewed reason. Brief and full results report ignored counts. With `--require-outcome`, begin each exception with `^`. Invalid, empty-matching and simple catch-all patterns are rejected at parse time. Review each exception against the event file. A broad expression such as `^GET .*` can still hide unrelated failures. |
| `action_duration` | `{"max_ms":1500}` | Wall time from invoking the typed action through its successful proof, including target resolution and browser round trips. At suite scope this checks the slowest proved action. |
| `element_count`, `attribute_equals` | `{"selector":"li.issue","equals":3}`, `{"selector":"button","attribute":"aria-expanded","equals":"true"}` | Count or exact DOM attribute. |
| `element_enabled`, `element_disabled`, `focused` | `{"selector":"#save"}` | Playwright enabled state or actual keyboard focus. Use a step such as `{"command":["press","Tab"]}` to exercise focus movement. |
| `element_text`, `element_value` | `{"selector":"#status","equals":"Approved"}` | `element_text` checks visibility on one element and compares its `innerText` exactly. `element_value` checks the current form-control value and keeps the value out of diagnostics. |
| `element_box`, `in_viewport` | `{"selector":"nav","x":0,"height":48,"tolerance_px":1}`, `{"selector":"dialog[open]"}` | Specified bounding-box coordinates/dimensions or full containment in the current CSS viewport. An explicit zero width or height can match a collapsed layout box. An element with `display:none` has no box. |
| `no_overlap`, `not_clipped` | `{"selector":"#save","other":"footer"}`, `{"selector":"#save"}` | Zero intersection area between rendered boxes or no overflow clipping by the element or its clipping ancestors. A fixed control can escape a scrolling wrapper when positioned relative to the viewport. Geometry uses axis-aligned CSS boxes. |
| `viewport_fit` | Bare kind | The document has no horizontal overflow. |
| `hit_target`, `font_size_at_least` | `{"selector":"button"}`, `{"selector":"p","min_px":16}` | The element or a descendant receives a center-point hit now, or a rendered element has at least this computed font size. A hit test cannot attest to a previous dispatch. |
| `computed_style` | `{"selector":"nav","property":"display","equals":"flex"}` | Exact computed CSS string. Supported properties include display, visibility, opacity, position, overflow-x/y, font-size/weight, line-height, color, background-color, pointer-events, transform, flex-direction and z-index. |
| `accessible_role`, `accessible_label` | `{"role":"dialog","name":"Confirm approval"}`, `{"label":"Email"}` | Exact Playwright accessible name or associated label. The expected count is one. `accessible_role` accepts an explicit `count`. |
| `accessibility` | Bare kind | Main document language and title, duplicate IDs, positive tabindex, missing image alternatives and unnamed buttons, links, text boxes, checkboxes, comboboxes, radios and search boxes. This smoke check covers a subset of accessibility issues. Scans at most 10,000 light-DOM elements and fails on overflow. Use explicit role, label and keyboard assertions for the flow. |
| `screenshot_matches` | `{"baseline":"baselines/approved.png","threshold":0.02,"max_diff_ratio":0.001}` | Same-sized reviewed PNG. A pixel differs if any RGBA channel changes by more than `threshold × 255`. At most `max_diff_ratio` of pixels may differ. Defaults are zero. |
| `project_check` | `{"name":"two_approvers"}` | A named synchronous predicate supplied by the invoking project returns exactly `true`. |

Native CSS selectors address the main document. For `element_count`, `element_text`, `attribute_equals` and `element_value`, add `"frame":"iframe#editor"` to inspect one loaded same-origin child document. An absent, cross-origin or loading frame cannot prove a count of zero. For native disclosures click `summary` and check `details[open]`. Each element comparison requires exactly one match, except an explicit count. Use a fixed viewport and a reviewed, committed PNG alongside the suite for visual checks. The verifier reads baselines under the suite directory and bounds both PNG bytes and decoded pixels. Compare a synthetic fixture at CSS-pixel scale with animations disabled and the caret hidden. The in-memory comparison uses actual pixels. A masked checkpoint will differ where controls are covered. Never replace a baseline just because a test failed.

For `element_text`, select the element that carries the message. Browsey compares its exact `innerText` and checks the words inside it, including nested spans. If “Not” is fully transparent in “Not saved”, the container fails checks for both “Not saved” and “saved”. Browsey never drops words to make an expectation match. An opacity of zero on an ancestor or the embedding frame also hides the message. Translucent text and visible text that overflows a zero-height box can pass. Use `equals: ""` to check that a visible status has cleared.

The check inspects up to 10,000 text nodes. For a larger container, select the specific label. Text scaled to zero or drawn with a fully transparent fill fails. Browsey follows accessible slots in open shadow roots. It cannot inspect private styles inside a closed shadow root. Use `screenshot_matches` when a gradient, stroke or shadow draws the letters, or when contrast, clipping or an overlay could hide them.

A step may declare `within_ms` (0–10000) alongside `expect` to poll unmet expectations within a bounded retry window. Each poll reuses the original event mark. A mismatch in observed console/network failures or a lost observer ends the step. For an absence check, first wait for the application to reach the state at which absence matters.

If an iframe appears after a click, set `within_ms` on that step. Browsey retries the read while the frame is missing or loading. It can also retry a read interrupted by navigation or replacement of an element. It clicks only once. Inaccessible or ambiguous frames fail the check.

## Existing page-map checks

`url_contains` and `text_visible` accept a string. The latter uses a case-insensitive substring of page copy or accessible labels. Suite expectations exclude role tokens and private control values. “Approved” can match “Not approved”. Use `element_text` for an exact status. `visible`, `gone`, `checked` and `unchecked` take an exact page-map target (ref, role or name) with case and whitespace normalized. Ambiguous controls fail. `gone` in `expect` requires a uniquely visible target before the action and absence from a complete viewport map afterwards. At suite level the starting state is the initial page. For static absence, use `element_count` with `equals: 0`. A scalar is shorthand for `text` or `target` as appropriate. `url_changed` and `page_changed` compare fresh observations on both sides of the step. Suite-level changes compare startup and the final state. Use `element_count` with a CSS selector when you need an exact count or DOM absence.

## Coverage and evidence limits

The built-in observer follows one application page from before the first navigation until the final snapshot. It retains up to 2,048 HTTP(S) requests, including the document and subresources, and 256 console warnings, errors, assertions or uncaught exceptions. Exceeding either limit fails the run with `event_limit`. A lost connection, additional application page or site service worker also prevents complete coverage.

At startup, at the end of the run and on steps with `request`, `no_failed_requests` or `project_check`, Browsey waits up to two seconds for in-flight requests to finish. It continues immediately when none are pending. A positive `within_ms` on a step replaces that default with the remaining step budget. If a save takes longer, check whether it persisted before repeating it. For future runs, set a suitable budget on the step that triggers the request, for example `{"click":"#save","within_ms":5000,"expect":{"request":{"method":"POST","path":"/save","status":200,"count":1}}}`.

Final checks and steps that check requests read the page after pending requests finish. If more requests arrive during that read, Browsey reads the page again within the same budget. A page that keeps changing during the read can fail with `network_changed_during_read`. For example, if “Saved” changes to “Rejected” before a response arrives, an HTTP 200 cannot make a final `element_text` check for “Saved” pass.

Other steps can check a loading state or a cancel button while a request runs. With a positive `within_ms` they poll the page without waiting for requests to finish. Otherwise they wait up to 500 ms. Unfinished requests appear in `coverage.network.running` or `running` in brief JSON. Every request must finish by the final snapshot.

Chrome sends no end event for an open stream, or for an answer with `Cache-Control: no-store` that the page never reads. A page that leaves one of those open fails at the end of the run.

WebSocket messages, arbitrary future timers and backend state are outside this observation scope. Use an application-visible completion condition to choose when to stop observing.

On native runs open `observation` in brief JSON or `observation.ref.path` in full JSON for the bounded event stream. HTTP evidence contains method, query-free URL, resource type, status, transport error and duration. Headers and bodies stay out of artifacts. An explicit field check can inspect a same-origin JSON response with an identity encoding and a verified byte length up to 64 KiB. Up to 32 field comparisons are accepted per suite. An absent Content-Length needs a bounded transfer size from the browser. Unknown sizes, compressed bodies, and sensitive field names cannot supply that proof. Checkpoint and failure screenshots mask form controls, frames, submitted text, and `[data-browsey-private]` regions. Other visible app data can still appear in the image.

## Project assertions

A project can supply a reviewed local Node module by explicitly passing `--checks ./verify/checks.mjs`. Suite JSON can name an export. It cannot load code. The module runs as trusted host code with the caller's process privileges. Library callers can import `runAdhoc` or `runPlan` from `browsey/verify` and pass the same named functions in `projectChecks`. Write pure synchronous predicates over the provided redacted page, network records, console issues, and action durations. They receive a detached snapshot, with no browser or CDP handle.

```js
export function two_approvers({ page }) {
  return page.content_complete === true && page.truncated === false &&
    page.elements.filter(element => element.role === "button" && element.label === "Approve").length === 2;
}
```

Use an explicit readiness check and a complete page map when a custom predicate claims a count or absence. A missing predicate, exception, non-boolean, or promise fails the check.
