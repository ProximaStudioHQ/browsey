# Typed actions

A typed action owns one mutation and a proof within a shared deadline. The caller can distinguish failure to find a target from a completed click whose expected result never appeared. That distinction decides whether a retry risks a duplicate write.

- `validation.mjs` accepts the public action. `resolution.mjs` matches role and name against a fresh complete enumeration. A ref disambiguates matching controls. A stale ref alone cannot authorize a different target.
- `runner.mjs` positions, re-resolves, dispatches once and polls observations. `observation.mjs` distinguishes a mismatch from evidence the provider could not supply. Preserve `execution.state` when a later step fails.
- `internal-context.mjs` confines private probes. Keep raw values and evaluation source outside receipts. A verification session's independent native listener observes the same browser through this transaction.

Run `node --test test/actions/*.test.mjs` and the local browser lane. Include a missing target, an ambiguous target, a successful dispatch with failed proof and a confirmed success when changing the transaction.
