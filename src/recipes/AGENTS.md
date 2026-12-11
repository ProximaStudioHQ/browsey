# Restricted replay

Recipes turn a supported read-only acquisition into a versioned procedure. Application tests that intentionally submit a write belong in `src/verify`. A verification suite, example, or successful manual click grants no new Recipe permission.

Follow `schema.mjs` for accepted nodes, `service.mjs` for validation and activation, and `replay.mjs` for execution and extraction. Keep the v4 form rules and v5 button rules aligned with `../providers/local/protocol-guard.mjs`. The guard must attach before the first request and remain effective through teardown. A lost attestation after dispatch requires reconciliation.

Run `node --test test/recipes/*.test.mjs test/providers/local/protocol-guard*.test.mjs` and `npm run test:browser`. When changing request policy, check what the fixture server actually received. A failed receipt alone cannot establish that a request was blocked.
