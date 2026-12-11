# Batches and read-only Recipes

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
